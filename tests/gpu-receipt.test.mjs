import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { checkPins, checkWorkerSet } from "../review/src/confidential/pins.js";
import {
  createGpuReceipt,
  gpuReceiptFormat,
  gpuReceiptMaxBytes,
  verifyGpuReceipt,
} from "../review/src/confidential/receipt.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const model = "z-ai/glm-5.3-flash";
const qwenModels = [
  "Qwen/Qwen3.6-35B-A3B-FP8",
  "Qwen/Qwen3-VL-30B-A3B-Instruct",
];
const requestHash = "1".repeat(64);
const responseHash = "2".repeat(64);
const offline = { hardware: false };

test("only the reviewed worker log and its exact scheduled expirations pass", async (t) => {
  const d = JSON.parse(await readFile(new URL("./fixtures/near-actions.json", import.meta.url), "utf8"));
  const log = d.composeManager.actions;
  const verify = (actions) => checkPins({
    ...d,
    composeManager: { ...d.composeManager, actions },
  }, "model");
  const seven = log.filter((_, i) => i !== 5);
  const six = seven.filter((event) => event.action !== "compose_stage");
  const clock = t.mock.method(Date, "now", () => Date.parse("2026-12-15T18:40:53Z"));
  await verify(log);
  await assert.rejects(verify(seven));
  clock.mock.mockImplementation(() => Date.parse("2026-12-15T18:40:54Z"));
  await verify(seven);
  await assert.rejects(verify(six));
  clock.mock.mockImplementation(() => Date.parse("2026-12-16T03:10:40Z"));
  for (const actions of [log, seven, six]) {
    await verify(actions);
    await assert.rejects(verify([...actions].reverse()));
    await assert.rejects(verify([...actions, actions[0]]));
    await assert.rejects(verify([{ ...actions[0], services: ["unknown"] }, ...actions.slice(1)]));
    await assert.rejects(verify(actions.slice(0, -1)));
  }
  await assert.rejects(verify(log.filter((event) => event.action !== "compose_stage")));
});

// Real Ed25519 signatures over synthetic hashes. The quote and GPU fields are
// structurally representative placeholders. They must never prove identity.
function fixture(id = model) {
  const { publicKey, secretKey } = ed25519.keygen();
  const signer = { signingAlgo: "ed25519", signingAddress: hex(publicKey) };
  const signedText = [id, requestHash, responseHash].join(":");
  const nonce = "3".repeat(64);
  const arch = "HOPPER";
  const quote = { nonce, intelQuote: "deadbeef", eventLog: [] };
  const result = {
    id: "sensitive-call-id",
    requestBody: "sensitive-input",
    responseBody: "sensitive-output",
    privateKey: "sensitive-key",
    signatureKind: "provider_tee",
    signature: {
      kind: "provider_tee",
      signer,
      signedText,
      signature: hex(ed25519.sign(Buffer.from(signedText), secretKey)),
    },
    attestation: {
      gpuEvidence: "verified",
      deploymentProvenance: "verified",
      tcbStatus: "UpToDate",
      signer,
      signingPublicKey: hex(publicKey),
      report: {
        ...quote,
        signer,
        signingPublicKey: hex(publicKey),
        appCompose: "{}",
        composeManagerAttestation: {
          ...quote,
          actions: [],
          actionsHash: "4".repeat(64),
        },
        nvidiaPayload: JSON.stringify({
          nonce,
          arch,
          evidence_list: [
            { nonce, arch, certificate: "YQ==", evidence: "Yg==" },
          ],
        }),
      },
    },
  };
  if (id !== model) return { ...result, attestations: [result.attestation] };
  const second = structuredClone(result.attestation);
  second.report.intelQuote = "c0ffee";
  return { ...result, attestations: [result.attestation, second] };
}

for (const id of qwenModels) {
  test(id + " accepts one signed report and rejects model substitutions and incorrect counts", async (t) => {
    const request = t.mock.method(globalThis, "fetch", () => {
      throw Error("Unexpected network request");
    });
    const result = fixture(id);
    const receipt = createGpuReceipt(result);
    assert.equal(receipt.attestations.length, 1);
    assert.deepEqual(await verifyGpuReceipt(receipt, offline), {
      model: id,
      signer: result.signature.signer.signingAddress,
      requestHash,
      responseHash,
      hardware: false,
    });
    const extra = structuredClone(result.attestation);
    extra.report.intelQuote = "c0ffee";
    for (const attestations of [[], [result.attestation, extra]]) {
      assert.throws(() => createGpuReceipt({ ...result, attestations }), /Malformed/);
      await assert.rejects(
        verifyGpuReceipt({ ...receipt, attestations: attestations.map((w) => w.report) }),
        /Malformed/,
      );
    }
    const swapped = structuredClone(receipt);
    swapped.signature.signedText = swapped.signature.signedText.replace(
      id,
      qwenModels.find((other) => other !== id),
    );
    await assert.rejects(verifyGpuReceipt(swapped), /signature is invalid/);
    assert.throws(() => createGpuReceipt(fixture(id.toLowerCase())), /Malformed/);
    assert.equal(request.mock.callCount(), 0);
  });
}

test("Qwen requires its exact deployment even when the other GLM worker shares the key", () => {
  const [shared, glmOnly] = [
    "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9",
    "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b",
  ].map((composeHash) => ({
    signingPublicKey: "a".repeat(64),
    deployment: { runtimeMeasurements: { composeHash } },
  }));
  checkWorkerSet([shared, glmOnly], model);
  assert.throws(() => checkWorkerSet([shared], model));
  for (const id of qwenModels) {
    checkWorkerSet([shared], id);
    assert.throws(() => checkWorkerSet([glmOnly], id));
    assert.throws(() => checkWorkerSet([shared, glmOnly], id));
    assert.throws(() => checkWorkerSet([shared], id.toLowerCase()));
  }
});

test("GPU export retains only signature and public worker reports", async () => {
  const verified = fixture();
  const receipt = createGpuReceipt(verified);
  assert.deepEqual(Object.keys(receipt), [
    "format",
    "signature",
    "attestations",
  ]);
  assert.equal(receipt.format, gpuReceiptFormat);
  assert.doesNotMatch(JSON.stringify(receipt), /sensitive-/);
  verified.signature.signedText = "changed";
  assert.deepEqual(await verifyGpuReceipt(receipt, offline), {
    model,
    signer: verified.signature.signer.signingAddress,
    requestHash,
    responseHash,
    hardware: false,
  });
});

test("GPU export won't substitute a gateway signature or incomplete worker checks", () => {
  const valid = fixture();
  assert.throws(() => createGpuReceipt({ ...valid, signatureKind: "gateway" }));
  for (const field of [
    "gpuEvidence",
    "deploymentProvenance",
    "tcbStatus",
    "signingPublicKey",
  ]) {
    const broken = fixture();
    delete broken.attestation[field];
    assert.throws(() => createGpuReceipt(broken));
  }
});

test("GPU signature rejects mutation of the model, either digest, signature, or worker", async () => {
  const valid = createGpuReceipt(fixture());
  for (const replacement of [model, requestHash, responseHash]) {
    const changed = structuredClone(valid);
    changed.signature.signedText = valid.signature.signedText.replace(
      replacement,
      "c".repeat(replacement.length),
    );
    await assert.rejects(
      verifyGpuReceipt(changed, offline),
      /signature is invalid|Malformed GPU receipt/,
    );
  }
  const badSig = structuredClone(valid);
  badSig.signature.signature = "0".repeat(128);
  await assert.rejects(
    verifyGpuReceipt(badSig, offline),
    /signature is invalid/,
  );
  valid.attestations[1] = fixture().attestation.report;
  await assert.rejects(verifyGpuReceipt(valid, offline), /mismatched signer/);
});

test("GPU receipt rejects unknown fields, hidden data and oversized imports before network checks", async (t) => {
  const request = t.mock.method(globalThis, "fetch", () => {
    throw Error();
  });
  const valid = createGpuReceipt(fixture());
  const payload = JSON.parse(valid.attestations[0].nvidiaPayload);
  payload.evidence_list[0].prompt = "private";
  for (const value of [
    { ...valid, format: "another" },
    { ...valid, attestations: [valid.attestations[0]] },
    { ...valid, attestations: [valid.attestations[0], valid.attestations[0]] },
    { ...valid, verified: true },
    { ...valid, signature: { ...valid.signature, kind: "gateway" } },
    {
      ...valid,
      attestations: [
        {
          ...valid.attestations[0],
          nvidiaPayload: JSON.stringify(payload),
        },
        valid.attestations[1],
      ],
    },
    {
      ...valid,
      attestations: [
        {
          ...valid.attestations[0],
          appCompose: "a".repeat(gpuReceiptMaxBytes),
        },
        valid.attestations[1],
      ],
    },
  ])
    await assert.rejects(verifyGpuReceipt(value));
  assert.equal(request.mock.callCount(), 0);
});

test("full GPU verification rejects a self-signed receipt with synthetic hardware", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () => {
    throw Error("offline");
  });
  const receipt = createGpuReceipt(fixture());
  await verifyGpuReceipt(receipt, offline);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(
    verifyGpuReceipt(receipt),
    /hardware evidence could not be verified/,
  );
});

test("GPU receipt CLI labels offline verification and fails on altered files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-receipt-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "receipt.json");
  const run = () =>
    spawnSync(
      process.execPath,
      ["cli/verify-gpu-receipt.mjs", "--offline", file],
      { encoding: "utf8" },
    );
  const valid = createGpuReceipt(fixture());
  await writeFile(file, JSON.stringify(valid));
  const ok = run();
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /hardware were not checked/);
  assert.match(ok.stdout, /"hardware": false/);
  valid.signature.signedText = valid.signature.signedText.replace(
    model,
    "other",
  );
  await writeFile(file, JSON.stringify(valid));
  assert.equal(run().status, 1);
  await writeFile(file, "invalid sensitive-input");
  const bad = run();
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stderr, /sensitive-input/);
});
