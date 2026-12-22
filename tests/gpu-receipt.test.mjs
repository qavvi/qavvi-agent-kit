import { deepseek1214Id, deepseek1214ResearchId, deepseekResearchId, qwenResearchId } from "../review/shared/gpu-models.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { checkPins, checkReceiptPins, checkReceiptWorkerSet, checkWorkerSet, receiptGeneration, verifyGpuEvidence } from "../review/src/confidential/pins.js";
import {
  createGpuReceipt,
  gpuReceiptFormat,
  gpuReceiptMaxBytes,
  verifyGpuReceipt,
} from "../review/src/confidential/receipt.js";

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const model = "z-ai/glm-5.3-flash";
const deepseek = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
const deepseekDeployments = [
  "b18b8dbec2fa098184d765e756b9a6d3773e992694ac476dce3610ba4005121e",
  "e3902667a26282dd8b4015a901848c521b20243a155a457148f88acf48a45959",
  "edabf8039210336d90fe966dfc4e48216551dfd8b05d54e96d3f3f0e0da850d4",
];
const qwen38 = "Qwen/Qwen3.8-27B";
const qwen38Measurements = {
  composeHash: "32e60a8437f1b78d3e1624020dabe28282308e6bdcdc2b4f60da681357db10fc",
  osImageHash: "91fd5d69ccee3e5ea4f2aeb8c9b632c4358c4ecfc29ba1aa6fb1e402af209829",
};
const qwenModels = [
  "Qwen/Qwen3.6-35B-A3B-FP8",
  "Qwen/Qwen3-VL-30B-A3B-Instruct",
];
const requestHash = "1".repeat(64);
const responseHash = "2".repeat(64);
const offline = { hardware: false };

test("historical receipts only accept the reviewed worker log and its exact scheduled expirations pass", async (t) => {
  const d = JSON.parse(await readFile(new URL("./fixtures/near-actions.json", import.meta.url), "utf8"));
  const log = d.composeManager.actions;
  await assert.rejects(checkPins(d, "model", model));
  const verify = (actions) => checkReceiptPins({
    ...d,
    composeManager: { ...d.composeManager, actions },
  }, model, "legacy");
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

test("the archived second Qwen 3.8 worker has model-specific launcher, OS and ordered log pins", async (t) => {
  const log = JSON.parse(await readFile(new URL("./fixtures/qwen38-actions.json", import.meta.url), "utf8"));
  const worker = {
    runtimeMeasurements: qwen38Measurements,
    composeManager: {
      runtimeMeasurements: qwen38Measurements,
      tcbStatus: "UpToDate",
      actions: log,
    },
  };
  await assert.rejects(checkPins(worker, "model", qwen38));
  await checkReceiptPins(worker, qwen38, "legacy");
  for (const id of [undefined, model, ...qwenModels, qwen38.toLowerCase()]) {
    await assert.rejects(checkReceiptPins(worker, id, "legacy"));
  }
  const changed = { ...qwen38Measurements, osImageHash: "f".repeat(64) };
  await assert.rejects(checkReceiptPins({ ...worker, runtimeMeasurements: changed }, qwen38, "legacy"));
  await assert.rejects(checkReceiptPins({
    ...worker,
    composeManager: { ...worker.composeManager, runtimeMeasurements: changed },
  }, qwen38, "legacy"));
  const verify = (actions) => checkReceiptPins({
    ...worker, composeManager: { ...worker.composeManager, actions },
  }, qwen38, "legacy");
  const removed = new Set();
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const i of [0, 1, 3, 4, 5]) {
    removed.add(i);
    const actions = log.filter((_, index) => !removed.has(index));
    now = Math.ceil(Date.parse(log[i].timestamp) / 1000) * 1000 + 7 * 86_400_000 - 1;
    await assert.rejects(verify(actions));
    now++;
    await verify(actions);
    await assert.rejects(verify([...actions].reverse()));
    await assert.rejects(verify([...actions, actions[0]]));
    await assert.rejects(verify(actions.slice(0, -1)));
    await assert.rejects(verify([{ ...actions[0], image: "modified" }, ...actions.slice(1)]));
  }
  await assert.rejects(verify(log.filter((_, index) => index !== 1)));
});

test("only a premature NVIDIA verdict can trigger one new verdict for the same evidence", async (t) => {
  t.mock.method(globalThis, "setTimeout", (done, ms) => {
    assert.ok(ms > 0 && ms <= 1100);
    done();
  });
  const premature = { code: "gpu.jwt_verification_failed", details: { reason: "not_yet_valid" } };
  for (const failure of [
    { ...premature, details: { reason: "expired" } },
    { ...premature, details: { reason: "nonce_mismatch" } },
    { ...premature, details: { reason: "invalid_signature" } },
    { ...premature, code: "gpu.attestation_rejected" },
    premature,
  ]) {
    const attempts = [];
    const verify = verifyGpuEvidence(async (payload) => {
      attempts.push(payload);
      throw Object.assign(new Error(), { failure });
    });
    await assert.rejects(verify("evidence"));
    assert.deepEqual(attempts, failure === premature ? ["evidence", "evidence"] : ["evidence"]);
  }
  let calls = 0;
  await verifyGpuEvidence(async () => {
    if (++calls === 1) throw Object.assign(new Error(), { failure: premature });
  })("evidence");
  assert.equal(calls, 2);
  const task = new AbortController();
  await assert.rejects(verifyGpuEvidence(async () => {
    task.abort();
    throw Object.assign(new Error(), { failure: premature });
  }, task.signal)("evidence"), { name: "AbortError" });
});

test("current gateway rejects the previous image and altered measurements", async () => {
  const runtimeMeasurements = {
    osImageHash: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
    composeHash: "38f2b5bb0a6d02b3639073dd833913122dc43fc30afcb874c23ad60db7c895c1",
  };
  await checkPins({ runtimeMeasurements }, "gateway");
  for (const change of [
    { osImageHash: "f".repeat(64) },
    { composeHash: "f8d01d5b5d8ba4b1f594a7bb92a9283f339435fd1da044860febaa9dc4a95e5d" },
    { composeHash: "c3044094e32352e601df9c3cf5ed9356b6f373f5e02b74585dc14392c6ac03ab" },
    { composeHash: "78550088315dbca12dcdf43d205b60ed74edadf548d58818680b5d463b05168e" },
  ]) {
    await assert.rejects(checkPins({ runtimeMeasurements: { ...runtimeMeasurements, ...change } }, "gateway"));
  }
  await assert.rejects(checkPins({ runtimeMeasurements, composeManager: {} }, "gateway"));
});

test("receipt verification cannot mix historical and current reports", () => {
  const record = (actionsHash) => ({ composeManagerAttestation: { actionsHash } });
  const oldShared = record("f5ca1cd5fc973583a22bec4afb39f79d7d6a25dde5955b8df295c13f4008c577");
  const oldGlm = record("4af2129aa12dfe08881df5f9f4ddf13d7932261ba33782f87b2b2d247a0ef49e");
  const earlyShared = record("5ba2055f648f3952f84bb20cd11afc2a8dec47112db8da07044c7d605a1e1e50");
  const earlyGlm = record("334ecb206312385459c02edf25c2931cbdc8fe28247565a6b71184dd965d473c");
  const shared = record("2a32dbac2c707575156e8e50859d71f963c9e3acea8665769efdea957a620fbc");
  const glm = record("d96c4dcc75d050108654bea9204b985a442e948aabd50d6aee0c9b496556f983");
  const updatedShared = record("62847e518b4282f3618da889416ecf395bbf5cd6f66c31803707b6d61a5ee2b5");
  const beforeProxy = record("efeffc308f1caf05ba964803f940b1ed285f231843bdd6665d376ef10e9139da");
  const restartedShared = record("7e78fb94e485787e456f1213c12ef99e090a5d7996032677e9a57a76294e8217");
  const updatedGlm = record("a6b45d97b4c003b40a592d01dc992685ca7ea44b4ec0181aeb076e9e4c820be4");
  const unchanged = record("93debb066dc1aac3cc48187a9cff25a31662cc0f8c58b2485b969c20b2aa340a");
  assert.equal(receiptGeneration([oldShared, oldGlm]), "legacy");
  assert.equal(receiptGeneration([earlyShared, earlyGlm]), "before-restart");
  assert.equal(receiptGeneration([earlyShared, unchanged]), "before-restart");
  assert.equal(receiptGeneration([shared, glm]), "morning");
  assert.equal(receiptGeneration([shared, unchanged]), "morning");
  assert.equal(receiptGeneration([updatedShared, updatedGlm]), "before-qwen-restart");
  assert.equal(receiptGeneration([updatedShared, unchanged]), "before-qwen-restart");
  assert.equal(receiptGeneration([restartedShared, updatedGlm]), "before-flux-removal");
  assert.equal(receiptGeneration([restartedShared, unchanged]), "before-flux-removal");
  assert.throws(() => receiptGeneration([beforeProxy, restartedShared]));
  assert.equal(receiptGeneration([beforeProxy, updatedGlm]), "before-proxy-update");
  assert.equal(receiptGeneration([beforeProxy, unchanged]), "before-proxy-update");
  const currentShared = record("893e7d0589907f898e72e690a0dc590d9cba3859ec0bd555c71f62d407bff77d");
  const previousShared = record("da2ad03bb4de2c3e23d8b4d5bffc6ac374f06f59b7731cbfe268b697e48b665e");
  const currentGlm = record("048bf84eabc5d75bd829b33f36c6a48de68092d2ff4e9f7bdea5f1aff4ae28ef");
  const currentQwen = record("fa83463f363643b367041b774135e74d7d74dfc9e88a2ac41fa705705aec72db");
  assert.equal(receiptGeneration([previousShared, currentGlm]), "before-dec21");
  assert.throws(() => receiptGeneration([previousShared, currentShared]));
  assert.equal(receiptGeneration([currentShared, currentGlm]), "current");
  assert.equal(receiptGeneration([currentShared, currentQwen]), "current");
  for (const pair of [[beforeProxy, currentGlm], [currentShared, updatedGlm],
    [beforeProxy, currentQwen], [currentShared, unchanged]]) {
    assert.throws(() => receiptGeneration(pair));
  }
  assert.throws(() => receiptGeneration([beforeProxy, glm]));
  assert.throws(() => receiptGeneration([updatedShared, glm]));
  assert.throws(() => receiptGeneration([shared, updatedGlm]));
  for (const set of [[], [oldShared, glm], [earlyShared, glm], [shared, earlyGlm], [oldShared, earlyGlm]]) {
    assert.throws(() => receiptGeneration(set));
  }
});

test("archived worker logs and their expiration states only verify saved receipts", async (t) => {
  const morning = JSON.parse(await readFile(new URL("./fixtures/near-dec16-actions.json", import.meta.url), "utf8"));
  const update = JSON.parse(await readFile(new URL("./fixtures/near-dec16-update.json", import.meta.url), "utf8"));
  const dec17 = JSON.parse(await readFile(new URL("./fixtures/near-dec17-update.json", import.meta.url), "utf8"));
  const restarted = [...morning.shared, ...update.shared, ...update.qwenRestart];
  const actions = {
    shared: [...restarted, ...dec17.shared],
    glm: [...morning.glm, ...update.glm],
    qwen38: morning.qwen38,
  };
  const { runtimeMeasurements: shared } = JSON.parse(await readFile(new URL("./fixtures/near-actions.json", import.meta.url), "utf8"));
  const glm = { ...shared, composeHash: "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b" };
  let now = Date.parse("2026-12-16T07:35:00Z");
  const sharedExpiry = Array.from({ length: 17 }, (_, i) => i + 5);
  t.mock.method(Date, "now", () => now);
  for (const [measurements, log, id, expire] of [
    [shared, actions.shared, model, sharedExpiry],
    [glm, actions.glm, model, [95, 96, 97, 98, 99, 100, 101, 102, 103, 104]],
    [shared, actions.shared, qwen38, sharedExpiry],
    [shared, actions.shared, qwenModels[0], sharedExpiry],
    [shared, actions.shared, qwenModels[1], sharedExpiry],
    [qwen38Measurements, actions.qwen38, qwen38, [1, 2, 3, 4, 5, 6, 7]],
    [{ ...shared, composeHash: deepseekDeployments[0] }, update.deepseekA, deepseek, [0, 1, 2, 4, 5]],
    [{ ...shared, composeHash: deepseekDeployments[1] }, update.deepseekB, deepseek, [43, 44, 45, 46, 47]],
    [{ ...shared, composeHash: deepseekDeployments[2] }, update.deepseekC, deepseek, [3, 4, 5, 6, 7, 8, 9, 11, 12]],
  ]) {
    const report = (actions, manager = {}) => ({
      runtimeMeasurements: measurements,
      composeManager: { runtimeMeasurements: measurements, actions, tcbStatus: "UpToDate", ...manager },
    });
    const verify = (actions, manager) => checkReceiptPins(report(actions, manager), id, "before-proxy-update");
    now = Date.parse("2026-12-16T07:35:00Z");
    if (log === actions.shared) {
      now = Date.parse("2026-12-17T07:14:00Z");
      await checkReceiptPins(report(restarted), id, "before-flux-removal");
      await assert.rejects(checkReceiptPins(report(log), id, "before-flux-removal"));
      for (let i = 0; i < dec17.shared.length; i++)
        await assert.rejects(verify([...restarted, ...dec17.shared.slice(0, i)]));
      const previous = [...morning.shared, ...update.shared];
      await checkReceiptPins(report(previous), id, "before-qwen-restart");
      await assert.rejects(checkReceiptPins(report(log), id, "before-qwen-restart"));
      await assert.rejects(verify(previous));
      await assert.rejects(verify([...previous, update.qwenRestart[0]]));
    }
    if (log === actions.shared || log === actions.glm) {
      const previous = log === actions.shared ? morning.shared : morning.glm;
      await checkReceiptPins(report(previous), id, "morning");
      await assert.rejects(checkReceiptPins(report(log), id, "morning"));
      await assert.rejects(verify(previous));
      const early = log.slice(0, log === actions.shared ? 6 : 101);
      await checkReceiptPins(report(early), id, "before-restart");
      await assert.rejects(checkReceiptPins(report(log), id, "before-restart"));
      await assert.rejects(verify(early));
    }
    if (log !== actions.qwen38) {
      now = Math.ceil(Date.parse(log.at(-1).timestamp) / 1000) * 1000 - 1;
      await assert.rejects(verify(log));
      now++;
    }
    await verify(log);
    await assert.rejects(checkReceiptPins(report(log), id, "current"));
    await assert.rejects(checkReceiptPins(report(log), id, "legacy"));
    await assert.rejects(verify(log, { tcbStatus: "OutOfDate" }));
    await assert.rejects(verify(log, { runtimeMeasurements: { ...measurements, osImageHash: "f".repeat(64) } }));
    const removed = new Set();
    for (const index of [null, ...expire]) {
      if (index !== null) removed.add(index);
      const retained = log.filter((_, i) => !removed.has(i));
      if (index !== null) {
        now = Math.ceil(Date.parse(log[index].timestamp) / 1000) * 1000 + 7 * 86_400_000 - 1;
        await assert.rejects(verify(retained));
        now++;
      }
      await verify(retained);
      await assert.rejects(checkPins(report(retained), "model", id));
      await assert.rejects(verify([...retained].reverse()));
      await assert.rejects(verify([...retained, retained[0]]));
      await assert.rejects(verify(retained.slice(0, -1)));
      await assert.rejects(verify([{ ...retained[0], image: "modified" }, ...retained.slice(1)]));
    }
  }
});

test("active workers require the full proxy update or exact time-gated retention states", async (t) => {
  const fixture = async (name) => JSON.parse(await readFile(
    new URL("./fixtures/" + name + ".json", import.meta.url), "utf8",
  ));
  const { runtimeMeasurements: shared } = await fixture("near-actions");
  const glm = { ...shared, composeHash: "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b" };
  const morning = await fixture("near-dec16-actions");
  const update = await fixture("near-dec16-update");
  const dec17 = await fixture("near-dec17-update");
  const dec18 = await fixture("near-dec18-update");
  const dec21 = await fixture("near-dec21-update");
  const sharedLog = [...morning.shared, ...update.shared, ...update.qwenRestart, ...dec17.shared];
  const range = (start, end) => Array.from({ length: end - start + 1 }, (_, i) => i + start);
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const [measurements, before, delta, ids, expire] of [
    [shared, [...sharedLog, ...dec18.shared], dec21.shared, [model, qwen38, ...qwenModels], [...range(3, 31), ...range(34, 40)]],
    [glm, [...morning.glm, ...update.glm], dec18.glm, [model], range(95, 106)],
    [qwen38Measurements, morning.qwen38, dec18.qwen38, [qwen38], range(1, 9)],
    // Three superseded events per DeepSeek worker had already expired.
    [{ ...shared, composeHash: deepseekDeployments[0] }, update.deepseekA.slice(3), dec18.deepseekA, [deepseek], range(1, 4)],
    [{ ...shared, composeHash: deepseekDeployments[1] }, update.deepseekB.filter((_, i) => i < 43 || i > 45), dec18.deepseekB, [deepseek], range(43, 46)],
    [{ ...shared, composeHash: deepseekDeployments[2] }, update.deepseekC.filter((_, i) => i < 3 || i > 5), dec18.deepseekC, [deepseek], range(3, 10)],
  ]) {
    const log = [...before, ...delta];
    const report = (actions, manager = {}) => ({
      runtimeMeasurements: measurements,
      composeManager: { runtimeMeasurements: measurements, actions, tcbStatus: "UpToDate", ...manager },
    });
    for (const id of ids) {
      const retired = measurements.composeHash === deepseekDeployments[2];
      const verify = (actions, manager) => retired
        ? checkReceiptPins(report(actions, manager), id, "before-dec21")
        : checkPins(report(actions, manager), "model", id);
      now = Date.parse("2026-12-22T05:00:00Z");
      if (retired) await assert.rejects(checkPins(report(log), "model", id));
      const previous = measurements === shared ? "before-dec21" : "before-proxy-update";
      await checkReceiptPins(report(before), id, previous);
      await assert.rejects(checkReceiptPins(report(log), id, previous));
      for (let i = 0; i < delta.length; i++)
        await assert.rejects(verify([...before, ...delta.slice(0, i)]));
      await assert.rejects(verify(log, { tcbStatus: "OutOfDate" }));
      await assert.rejects(verify(log, { runtimeMeasurements: { ...measurements, osImageHash: "f".repeat(64) } }));
      const removed = new Set();
      for (const index of [null, ...expire]) {
        if (index !== null) removed.add(index);
        const retained = log.filter((_, i) => !removed.has(i));
        const event = index === null ? log.at(-1) : log[index];
        const age = index === null ? 0 : 7 * 86_400_000;
        now = Math.ceil(Date.parse(event.timestamp) / 1000) * 1000 + age - 1;
        await assert.rejects(verify(retained));
        now++;
        await verify(retained);
        await checkReceiptPins(report(retained), id, retired ? "before-dec21" : "current");
        await assert.rejects(verify([...retained].reverse()));
        await assert.rejects(verify([...retained, retained[0]]));
        await assert.rejects(verify(retained.slice(0, -1)));
        await assert.rejects(verify([{ ...retained[0], image: "modified" }, ...retained.slice(1)]));
      }
    }
  }
});

test("DeepSeek pins the live pair and keeps the old triple only for archived receipts", () => {
  const workers = (signingPublicKey) => deepseekDeployments.map((composeHash) => ({
    signingPublicKey, deployment: { runtimeMeasurements: { composeHash } },
  }));
  const current = workers("236f5a6b91dd47dc3b7b36e43d4eb531a042ffb8f8fbf3a1555b78cef4fdda4c");
  const research = workers("88fbc43bdd80a7cc51c3f47ac7ec88b37efe2471b4e20a651281fbd81adcee78");
  const active = current.slice(0, 2);
  checkWorkerSet(active, deepseek);
  checkReceiptWorkerSet([...active].reverse(), deepseek, "current");
  checkReceiptWorkerSet(current, deepseek, "before-dec21");
  assert.throws(() => checkReceiptWorkerSet(active, deepseek, "before-dec21"));
  assert.throws(() => checkReceiptWorkerSet(research, deepseek, "before-dec21"));
  for (const wrong of [current, [active[0]], [active[0], active[0]], research.slice(0, 2), current.slice(1), [...current, current[0]], research,
    [current[0], current[1], current[1]], [current[0], research[1], current[2]]]) {
    assert.throws(() => checkWorkerSet(wrong, deepseek));
    assert.throws(() => checkReceiptWorkerSet(wrong, deepseek, "current"));
  }
  for (const id of [model, ...qwenModels, qwen38, deepseek.toLowerCase()]) {
    assert.throws(() => checkWorkerSet(current, id));
  }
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
  if (id !== model && id !== qwen38 && id !== deepseek) return { ...result, attestations: [result.attestation] };
  const second = structuredClone(result.attestation);
  second.report.intelQuote = "c0ffee";
  if (id === deepseek) {
    const third = structuredClone(result.attestation);
    third.report.intelQuote = "abc123";
    return { ...result, attestations: [result.attestation, second, third] };
  }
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

test("Qwen 3.8 requires both reports, even for offline signature verification", async () => {
  const verified = fixture(qwen38);
  const receipt = createGpuReceipt(verified);
  assert.equal((await verifyGpuReceipt(receipt, offline)).model, qwen38);
  assert.throws(() => createGpuReceipt({ ...verified, attestations: [verified.attestation] }));
  await assert.rejects(verifyGpuReceipt({ ...receipt, attestations: receipt.attestations.slice(1) }, offline));
  const renamed = structuredClone(receipt);
  renamed.signature.signedText = renamed.signature.signedText.replace(qwen38, model);
  await assert.rejects(verifyGpuReceipt(renamed, offline), /signature is invalid/);
});

test("DeepSeek receipts allow only the live pair and archived triple of distinct reports", async () => {
  const receipt = createGpuReceipt(fixture(deepseek));
  assert.equal((await verifyGpuReceipt(receipt, offline)).model, deepseek);
  const [a, b, c] = receipt.attestations;
  assert.equal((await verifyGpuReceipt({ ...receipt, attestations: [a, b] }, offline)).model, deepseek);
  for (const attestations of [[a], [a, a], [a, a, c], [a, b, c, a]]) {
    await assert.rejects(verifyGpuReceipt({ ...receipt, attestations }, offline), /Malformed/);
  }
});

test("every route requires its exact deployment set even when workers share a key", () => {
  const [shared, glmOnly] = [
    "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9",
    "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b",
  ].map((composeHash) => ({
    signingPublicKey: "a".repeat(64),
    deployment: { runtimeMeasurements: { composeHash } },
  }));
  const qwenOnly = {
    signingPublicKey: shared.signingPublicKey,
    deployment: { runtimeMeasurements: qwen38Measurements },
  };
  const qwenKey = "89154a43a47684742c3d1753252bb6f49f61da9d8c84fc9b1def2df130cb2d93";
  shared.signingPublicKey = qwenOnly.signingPublicKey = glmOnly.signingPublicKey = qwenKey;
  checkWorkerSet([shared, qwenOnly], qwen38);
  checkWorkerSet([qwenOnly, shared], qwen38);
  for (const workers of [
    [shared], [qwenOnly], [shared, shared], [shared, glmOnly], [glmOnly, qwenOnly],
    [shared, qwenOnly, glmOnly], [shared, { ...qwenOnly, signingPublicKey: "b".repeat(64) }],
  ]) assert.throws(() => checkWorkerSet(workers, qwen38));
  assert.throws(() => checkWorkerSet([shared, qwenOnly], model));
  checkReceiptWorkerSet([shared, glmOnly], model, "legacy");
  assert.throws(() => checkReceiptWorkerSet([glmOnly, glmOnly], model, "legacy"));
  assert.throws(() => checkReceiptWorkerSet([shared, glmOnly], model, "before-restart"));
  assert.throws(() => checkWorkerSet([shared, glmOnly], model));
  const current = { ...shared, signingPublicKey: "5a0210f2442c79355784f9de021985429561da5bacc3a4424b01ac52b7e0caff" };
  const activeGlm = { ...glmOnly, signingPublicKey: current.signingPublicKey };
  checkWorkerSet([current, activeGlm], model);
  checkReceiptWorkerSet([activeGlm, current], model, "current");
  for (const subset of [[current], [activeGlm], [current, current], [activeGlm, activeGlm], [current, glmOnly]]) {
    assert.throws(() => checkWorkerSet(subset, model));
    assert.throws(() => checkReceiptWorkerSet(subset, model, "current"));
    assert.throws(() => checkReceiptWorkerSet(subset, model, "legacy"));
  }
  assert.throws(() => checkWorkerSet([shared], model));
  for (const id of qwenModels) {
    shared.signingPublicKey = id.includes("3.6")
      ? "89fb781a9530473a6d3bddd6bb0a0536c8d155058798edae88b19153bd8f4350"
      : "c6eb7050db6f17486e179a0b393b73430e2db4e08d4dfb5d8fa1f8e2f8d98b6d";
    checkWorkerSet([shared], id);
    assert.throws(() => checkWorkerSet([glmOnly], id));
    assert.throws(() => checkWorkerSet([qwenOnly], id));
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

test("direct Node chat verifies each reply and withholds text on a mismatched receipt", {
  skip: process.versions.node.localeCompare("24.22.1", "en", { numeric: true }) < 0,
}, async (t) => {
  // Simulate the SDK boundary only. No hardware, prompt, or key leaves the test.
  const { createConfidentialClient } = await import("qavvi-agent-kit/confidential");
  const { InferenceClient } = await import("@nearai/inference-sdk/node");
  const id = qwenModels[0];
  const proof = fixture(id);
  const composeHash = "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9";
  const deployment = { runtimeMeasurements: { composeHash } };
  // A public verification vector from a Qavvi QA call. Only the signature
  // and two ciphertext hashes are real. The hardware reports are stubs.
  proof.signature.signedText = "Qwen/Qwen3.6-35B-A3B-FP8:bc79dbf7ea46c0b1f3e54ad2b2a0fd7c3b331878e18ee031da8c8bfdb43cac19:1579151a5244d00018765d4b87c061da44f1cb6c448e0cef7376f428bdc000ae";
  proof.signature.signature = "94fd54ba4a5a43c16e635b870b1bcbc7d204100c03e5c6c832037a53c991732f41d0e9de31f5b988c9f72424dddc951cd8df92df571b24acfd3bb24710479c0a";
  const publicKey = "89fb781a9530473a6d3bddd6bb0a0536c8d155058798edae88b19153bd8f4350";
  proof.signature.signer.signingAddress = publicKey;
  for (const a of [proof.attestation, proof.attestation.report]) {
    a.signingPublicKey = publicKey;
    a.signer.signingAddress = publicKey;
  }
  proof.attestation.deployment = deployment;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requests.push(String(url));
    return Response.json({ available: true, model: id });
  });
  const seen = [];
  t.mock.method(InferenceClient.prototype, "verify", async (model) => {
    seen.push(model);
    return {
      models: proof.attestations,
      gateway: { deploymentProvenance: "verified", deployment },
      verifiedAt: Date.now(),
    };
  });
  const submitted = [];
  t.mock.method(InferenceClient.prototype, "sendSecureCompletion", async ({ request }) => {
    submitted.push(await request.json());
    return {
      protocol: "chat",
      requestBody: new Uint8Array(),
      response: Response.json({ encrypted_response: "synthetic" }),
      decryptJsonResponse: async () => Response.json({
        id: proof.id,
        model: id,
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        choices: [{ finish_reason: "stop", message: { content: "private reply" } }],
      }),
    };
  });
  t.mock.method(InferenceClient.prototype, "verifyResponse", async () => proof);
  const client = createConfidentialClient({ model: id, maxCalls: 2 });
  assert.deepEqual((await client.verify()).workers, [composeHash]);
  assert.equal(client.remaining, 2);
  const body = { messages: [{ role: "user", content: "original" }], max_completion_tokens: 50 };
  const pending = client.chat(body);
  body.messages[0].content = "changed";
  const reply = await pending;
  assert.equal(reply.text, "private reply");
  assert.equal(reply.finish, "stop");
  assert.equal(reply.usage.total_tokens, 4);
  assert.equal((await verifyGpuReceipt(reply.receipt, offline)).model, id);
  assert.doesNotMatch(JSON.stringify(reply.receipt), /private reply|original|sensitive/);
  assert.equal(submitted[0].messages[0].content, "original");
  assert.equal(submitted[0].max_tokens, 50);
  assert.equal(submitted[0].stream, false);
  proof.signature.signedText = [id, responseHash, responseHash].join(":");
  await assert.rejects(client.chat(body), /No verified reply/);
  assert.equal(client.remaining, 0);
  assert.deepEqual(seen, [id, id, id]);
  assert.equal(submitted.length, 2);
  assert.deepEqual(requests, Array(2).fill("https://qavvi.xyz/api/confidential/v1/status?model=" + encodeURIComponent(id)));
});

test("research and regular models on the same hardware cannot exchange signing keys", () => {
  for (const [standard, research, hashes, signingPublicKey] of [
    [deepseek, deepseekResearchId, deepseekDeployments.slice(0, 2),
      "88fbc43bdd80a7cc51c3f47ac7ec88b37efe2471b4e20a651281fbd81adcee78"],
    [qwen38, qwenResearchId, ["e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9", qwen38Measurements.composeHash],
      "a98ab3b8ad5da12d18bf8896bafbefa52fe1b7d721de695a235bdecd68fdb07e"],
  ]) {
    const reports = hashes.map((composeHash) => ({
      signingPublicKey, deployment: { runtimeMeasurements: { composeHash } },
    }));
    checkWorkerSet(reports, research);
    assert.throws(() => checkWorkerSet(reports, standard));
    assert.throws(() => checkReceiptWorkerSet(reports, standard, "current"));
    reports[0].report = { modelName: standard };
    assert.throws(() => checkWorkerSet(reports, research));
  }
});

test("AMD deployment with a shared manifest requires the two approved processors and exact route key", async () => {
  const runtimeMeasurements = {
    composeHash: "ae58532f90da82a0ca72ed0acab8bcafa5c40b5172cc853eebed542f6919f311",
    snpLaunchMeasurement: "88eb78db63abd0a11b69563da09dd4e9088a73a4c80a6661aae04061c9e7d57f88723640bc6246583c80859f1ff5778e",
  };
  const deployment = { runtimeMeasurements };
  // Synthetic framing for testing the post-verification replica filter only.
  const reports = ["1249069ca70f0fad", "f1a074e894fc1867"].map((id) => ({
    signingPublicKey: "9ea0eac49b49624d5567c5b4f2d093beabe610e98e5e494cb20b22f27d754aa7",
    deployment,
    report: { modelName: deepseek1214Id, dstackAttestation: ("0003811205000000".padEnd(840, "0") + id).padEnd(8768, "0") },
  }));
  await checkPins(deployment, "model", deepseek1214Id);
  await assert.rejects(checkPins(deployment, "model", deepseek));
  await assert.rejects(checkPins({ ...deployment, composeManager: {} }, "model", deepseek1214Id));
  for (const k of Object.keys(runtimeMeasurements))
    await assert.rejects(checkPins({ runtimeMeasurements: { ...runtimeMeasurements, [k]: "changed" } }, "model", deepseek1214Id));
  checkWorkerSet(reports, deepseek1214Id);
  checkReceiptWorkerSet([...reports].reverse(), deepseek1214Id, "current");
  assert.throws(() => checkWorkerSet(reports, deepseek1214ResearchId));
  const [first, second] = reports;
  for (const wrong of [[first], [first, first], [first, second, first],
      [first, { ...second, report: { dstackAttestation: first.report.dstackAttestation.slice(0, -2) + "aa" } }],
      [first, { ...second, report: { dstackAttestation: first.report.dstackAttestation.replace("1249069c", "00000000") } }],
      [first, { ...second, signingPublicKey: "a".repeat(64) }]]) {
    assert.throws(() => checkWorkerSet(wrong, deepseek1214Id));
    assert.throws(() => checkReceiptWorkerSet(wrong, deepseek1214Id, "current"));
  }
});
