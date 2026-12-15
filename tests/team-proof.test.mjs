import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { gpuReceiptFormat } from "../review/src/confidential/receipt.js";
import { verifyTeamProof, teamProofLimit } from "../src/team-proof.mjs";

const encode = (data) => Buffer.from(JSON.stringify(data));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const hex = (value) => Buffer.from(value).toString("hex");
const model = "Qwen/Qwen3.6-35B-A3B-FP8";
// Synthetic worker reports exercise the offline schema and prove no hardware.
function step(role, index) {
  const { secretKey, publicKey } = ed25519.keygen();
  const signingPublicKey = hex(publicKey);
  const signer = { signingAddress: signingPublicKey, signingAlgo: "ed25519" };
  const signedText = [
    model,
    hash("request" + index),
    hash("response" + index),
  ].join(":");
  const signature = hex(ed25519.sign(Buffer.from(signedText), secretKey));
  secretKey.fill(0);
  const nonce = hash("nonce"),
    arch = "HOPPER";
  const quote = { nonce, intelQuote: "c0ffee", eventLog: [] };
  return {
    role,
    model,
    receipt: {
      format: gpuReceiptFormat,
      signature: { kind: "provider_tee", signedText, signature, signer },
      attestations: [
        {
          ...quote,
          signer,
          signingPublicKey,
          appCompose: "{}",
          composeManagerAttestation: {
            ...quote,
            actions: [],
            actionsHash: hash("actions"),
          },
          nvidiaPayload: JSON.stringify({
            nonce,
            arch,
            evidence_list: [
              { nonce, arch, certificate: "YQ==", evidence: "Yg==" },
            ],
          }),
        },
      ],
    },
  };
}

const sample = () => ["Analyst", "Critic", "Editor"].map(step);
function seal(steps = sample()) {
  const format = "qavvi.team-proof.v1";
  const rows = steps.map(({ role, model, receipt }) => [
    role,
    model,
    hash(encode(receipt)),
  ]);
  const { publicKey, secretKey } = ml_dsa65.keygen();
  const signature = hex(ml_dsa65.sign(encode([format, rows]), secretKey));
  secretKey.fill(0);
  return {
    fingerprint: hash(publicKey),
    bundle: { format, publicKey: hex(publicKey), signature, steps },
  };
}

test("Offline team proof checks ordered steps and legitimate prefixes without network", async (t) => {
  const request = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network request"),
  );
  for (const roles of [
    ["Analyst", "Critic", "Editor"],
    ["Writer", "Reviewer"],
    ["Advisor"],
  ]) {
    const { bundle, fingerprint } = seal(roles.map(step));
    assert.deepEqual(await verifyTeamProof(encode(bundle), fingerprint), {
      fingerprint,
      hardware: false,
      steps: roles.map((role) => ({ role, model })),
    });
  }
  assert.equal(request.mock.callCount(), 0);
});

test("Team seal rejects a substituted key, changed reports, reordered steps and extra content before any hardware calls", async (t) => {
  const request = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network request"),
  );
  const { bundle, fingerprint } = seal();
  await assert.rejects(verifyTeamProof(encode(bundle)));
  await assert.rejects(
    verifyTeamProof(encode(seal(bundle.steps).bundle), fingerprint),
  );
  await assert.rejects(
    verifyTeamProof(Buffer.alloc(teamProofLimit + 1), fingerprint),
  );
  for (const change of [
    (b) => b.steps.pop(),
    (b) => b.steps.reverse(),
    (b) => (b.steps[0].receipt.attestations[0].appCompose = "changed"),
    (b) => (b.steps[0].prompt = "unexpected"),
    (b) => (b.answer = "unexpected"),
    (b) => (b.signature = "0".repeat(b.signature.length)),
    (b) => (b.format = "unknown"),
  ]) {
    const changed = structuredClone(bundle);
    change(changed);
    await assert.rejects(
      verifyTeamProof(encode(changed), fingerprint, { hardware: true }),
    );
  }
  assert.equal(request.mock.callCount(), 0);
});

test("An authentic team seal cannot excuse forged worker signatures, reused exchanges or wrong models and roles", async () => {
  for (const change of [
    (s) => (s[1].receipt = s[0].receipt),
    (s) => (s[0].receipt.signature.signedText += "x"),
    (s) => (s[0].receipt.signature.signature = "00".repeat(64)),
    (s) => (s[0].model = "z-ai/glm-5.3-flash"),
    (s) => (s[1].role = "Reviewer"),
    (s) => s.splice(0, 3),
  ]) {
    const steps = sample();
    change(steps);
    const { bundle, fingerprint } = seal(steps);
    await assert.rejects(verifyTeamProof(encode(bundle), fingerprint));
  }
});

test("CLI needs a separate fingerprint, refuses ambiguous arguments, identifies partial proofs and suppresses untrusted output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-team-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "proof.json");
  const { bundle, fingerprint } = seal(sample().slice(0, 2));
  await writeFile(file, encode(bundle));
  const run = (...args) =>
    spawnSync(process.execPath, ["cli/verify-team-proof.mjs", ...args, file], {
      encoding: "utf8",
    });
  const ok = run("--fingerprint", fingerprint);
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /Offline check only/);
  assert.match(ok.stdout, /2 of 3/);
  assert.equal(run().status, 2);
  assert.equal(
    run("--fingerprint", fingerprint, "--offline", "--hardware").status,
    2,
  );
  assert.equal(run("--fingerprint", "a".repeat(64)).status, 1);
  await writeFile(file, encode({ ...bundle, prompt: "private marker" }));
  const failed = run("--offline", "--fingerprint", fingerprint);
  assert.equal(failed.status, 1);
  assert.doesNotMatch(failed.stderr + failed.stdout, /private marker/);
});
