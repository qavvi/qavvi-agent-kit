import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  cancelSchedule,
  prepareSchedule,
  scheduleStatus,
  tickSchedule,
  waitUntil,
} from "../src/schedule.mjs";
import { gpuReceiptFormat } from "../review/src/confidential/receipt.js";

const model = "Qwen/Qwen3.6-35B-A3B-FP8";
const hex = (value) => Buffer.from(value).toString("hex");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const settings = {
  format: "qavvi-studio-agent-v1",
  name: "Draft",
  description: "Make a short summary.",
  instructions: "Summarize this text.",
  starters: [],
  model,
  maxTokens: 256,
  maxWords: 8,
  required: "Summary",
  forbidden: "",
};
const { secretKey, publicKey } = ml_dsa65.keygen();
const fingerprint = digest(publicKey);
const format = "qavvi.agent.v1";
const signed = JSON.stringify({
  format,
  agent: settings,
  publicKey: hex(publicKey),
  signature: hex(
    ml_dsa65.sign(Buffer.from(JSON.stringify([format, settings])), secretKey),
  ),
});
secretKey.fill(0);

// ConfidentialChat itself checks hardware. The stub tests the scheduler's
// additional offline signature check against synthetic wire digests only.
function response(id = model) {
  const { publicKey, secretKey } = ed25519.keygen();
  const signer = { signingAlgo: "ed25519", signingAddress: hex(publicKey) };
  const signedText = [id, "1".repeat(64), "2".repeat(64)].join(":");
  const nonce = "3".repeat(64);
  const quote = { nonce, intelQuote: "deadbeef", eventLog: [] };
  const arch = "HOPPER";
  return {
    text: "Summary of private tasks.",
    finish: "stop",
    receipt: {
      format: gpuReceiptFormat,
      signature: {
        kind: "provider_tee",
        signer,
        signedText,
        signature: hex(ed25519.sign(Buffer.from(signedText), secretKey)),
      },
      attestations: [
        {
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
      ],
    },
  };
}

const interval = 15 * 60 * 1000;
async function directory(t) {
  const base = await mkdtemp(join(tmpdir(), "schedule-test-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const dir = join(base, "schedule");
  const agentFile = join(base, "agent.json");
  const inputs = [join(base, "first.txt"), join(base, "second.txt")];
  await writeFile(agentFile, signed);
  await writeFile(inputs[0], "Summarize the report for person@example.org");
  await writeFile(inputs[1], "Describe the second task.");
  const start = Date.now();
  return { dir, agentFile, fingerprint, start, minutes: 15, inputs };
}

test("masked snapshots, exact approvals, durable one-shot claims, private local output", async (t) => {
  const options = await directory(t);
  const { dir, start } = options;
  const summary = await prepareSchedule(options);
  const { approval } = summary;
  assert.equal(summary.checks, 2);
  assert.equal(summary.taskCount, 2);
  const preview = await readFile(join(dir, "plan.json"), "utf8");
  assert.equal(digest(preview), approval);
  assert.doesNotMatch(preview, /example\.org/);
  assert.match(preview, /\[EMAIL_1\]/);
  await writeFile(options.inputs[0], "Replacement input.");
  const clock = t.mock.method(Date, "now", () => start - 100);
  const executor = t.mock.fn(async () => response());
  const run = () => tickSchedule(dir, approval, executor);
  assert.equal((await run()).state, "waiting");
  assert.equal(executor.mock.callCount(), 0);
  clock.mock.mockImplementation(() => start);
  assert.deepEqual(
    (await Promise.all([run(), run()])).map((x) => x.state).sort(),
    ["claimed", "completed"],
  );
  assert.equal((await run()).state, "claimed");
  assert.equal(executor.mock.callCount(), 1);
  const [task, signal] = executor.mock.calls[0].arguments;
  assert.deepEqual(task, JSON.parse(preview).tasks[0]);
  assert.ok(signal instanceof AbortSignal);
  const slot = join(dir, "task-01");
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  for (const path of [
    "plan.json",
    "agent.json",
    "task-01/answer.txt",
    "task-01/receipt.json",
    "task-01/status.json",
  ])
    assert.equal((await stat(join(dir, path))).mode & 0o777, 0o600);
  assert.equal(
    await readFile(join(slot, "answer.txt"), "utf8"),
    "Summary of private tasks.",
  );
  assert.doesNotMatch(
    await readFile(join(slot, "receipt.json"), "utf8"),
    /Summary|EMAIL_1/,
  );
  assert.deepEqual(
    (await scheduleStatus(dir)).tasks.map((r) => r.state),
    ["completed", "waiting"],
  );
  clock.mock.mockImplementation(() => start + interval);
  assert.equal((await run()).state, "completed");
  assert.deepEqual(
    executor.mock.calls[1].arguments[0],
    JSON.parse(preview).tasks[1],
  );
});

test("raw keys, pass files and agent link secrets never enter plans, including on reload", async (t) => {
  const options = await directory(t);
  const { dir, inputs } = options;
  const key = "0123456789AbCdEf".repeat(4);
  const pass = "a".repeat(182) + "." + "b".repeat(768);
  const credentials = [
    key + "\n",
    "Bearer " + key,
    "QAVVI_LOCAL_KEY=" + key,
    "QAVVI_GATEWAY_LOCAL_KEY=" + key.toLowerCase(),
    key.match(/.{8}/g).join(":"),
    key.match(/.{32}/g).join("\n"),
    key.replaceAll("0", "%30"),
    key.replaceAll("0", "\\u0030"),
    "https://qavvi.xyz/studio#agent=" + key + "." + key,
    "#revoke-agent=" + key,
    pass,
    JSON.stringify({ format: "qavvi.passes.v1", passes: [pass] }),
    '{"format":"qavvi.passes.locked.v1"}',
    '{"format":"qavvi.passes.practice.v1"}',
    '{"algorithm":"ML-DSA-65","secretKey":"fixture-only"}',
    "sk-proj-synthetic_fixture_value",
    "-----BEGIN PRIVATE KEY-----\nfixture",
  ];
  for (const sample of credentials) {
    await writeFile(inputs[1], sample);
    await assert.rejects(
      prepareSchedule(options),
      /Unsafe or changed schedule/,
    );
    await assert.rejects(stat(dir), { code: "ENOENT" });
  }

  // Even a previously created plan with a matching digest is blocked.
  await writeFile(inputs[1], "second task");
  await prepareSchedule(options);
  const file = join(dir, "plan.json");
  const plan = JSON.parse(await readFile(file, "utf8"));
  const execute = t.mock.fn();
  for (const sample of [key, pass]) {
    plan.tasks[0].messages[1].content = sample;
    const raw = JSON.stringify(plan, null, 2) + "\n";
    await writeFile(file, raw);
    await assert.rejects(tickSchedule(dir, digest(raw), execute));
    await assert.rejects(stat(join(dir, "task-01")), { code: "ENOENT" });
  }
  assert.equal(execute.mock.callCount(), 0);
});

test("mismatched or tampered plans, unsigned changes and unsafe directories never dispatch", async (t) => {
  const options = await directory(t);
  const { dir } = options;
  const { approval } = await prepareSchedule(options);
  const executor = t.mock.fn();
  const run = (pin) => tickSchedule(dir, pin, executor);
  for (const pin of [undefined, "", "a".repeat(64)])
    await assert.rejects(run(pin));
  const plan = join(dir, "plan.json");
  const data = await readFile(plan, "utf8");
  const changed = data.replace("Summarize the report", "Export the details");
  assert.notEqual(changed, data);
  await writeFile(plan, changed);
  await assert.rejects(run(approval));
  const extra = JSON.parse(data);
  extra.tasks[0].tools = [];
  const injected = JSON.stringify(extra, null, 2) + "\n";
  await writeFile(plan, injected);
  await assert.rejects(run(digest(injected)));
  await writeFile(plan, data);
  await chmod(dir, 0o755);
  await assert.rejects(run(approval));
  await chmod(dir, 0o700);
  await writeFile(
    join(dir, "agent.json"),
    signed.replace("Summarize", "Substitute"),
  );
  await assert.rejects(run(approval));
  assert.equal(executor.mock.callCount(), 0);
});

test("rejects unsafe input, bad fingerprints, invalid limits and reuse of schedule directories", async (t) => {
  const options = await directory(t);
  const { inputs, dir } = options;
  const link = inputs[0] + ".link";
  await symlink(inputs[0], link);
  for (const overrides of [
    { minutes: 1 },
    { minutes: 1441 },
    { minutes: 15.5 },
    { fingerprint: "0".repeat(64) },
    { inputs: [] },
    { inputs: Array(13).fill(inputs[0]) },
    { inputs: [link] },
    { start: 0 },
    { start: Date.now() + 31 * 86400000 },
  ])
    await assert.rejects(prepareSchedule({ ...options, ...overrides }));
  for (const input of [
    " ",
    "a".repeat(12001),
    Buffer.from([0xff]),
    "test\x00",
  ]) {
    await writeFile(inputs[0], input);
    await assert.rejects(prepareSchedule(options));
  }
  await writeFile(inputs[0], "Summarize my notes.");
  await mkdir(dir, { mode: 0o700 });
  await assert.rejects(prepareSchedule(options));
  await assert.rejects(cancelSchedule(dir));
  assert.deepEqual(await readdir(dir), []);
});

test("cancellation stops all future work and an interrupted slot stays claimed", async (t) => {
  const { dir, approval } = await plan(t);
  const chat = t.mock.fn();
  await mkdir(join(dir, "task-01"), { mode: 0o700 });
  assert.equal((await tickSchedule(dir, approval, chat)).state, "claimed");
  await cancelSchedule(dir);
  await cancelSchedule(dir);
  await waitUntil(dir, new Date(Date.now() + interval).toISOString());
  assert.equal((await tickSchedule(dir, approval, chat)).state, "cancelled");
  assert.deepEqual(
    (await scheduleStatus(dir)).tasks.map((v) => v.state),
    ["claimed", "cancelled"],
  );
  assert.equal(chat.mock.callCount(), 0);
});

async function plan(t) {
  const options = await directory(t);
  return { ...options, approval: (await prepareSchedule(options)).approval };
}

test("no catch-up bursts for expired windows", async (t) => {
  const { dir, approval, start } = await plan(t);
  const clock = t.mock.method(Date, "now", () => start + interval);
  const chat = t.mock.fn(async () => response());
  const result = await tickSchedule(dir, approval, chat);
  assert.equal(result.name, "task-02");
  assert.equal(chat.mock.callCount(), 1);
  assert.deepEqual(
    (await scheduleStatus(dir)).tasks.map((r) => r.state),
    ["missed", "completed"],
  );
  clock.mock.mockImplementation(() => start + 2 * interval);
  assert.equal((await tickSchedule(dir, approval, chat)).state, "expired");
  assert.equal(chat.mock.callCount(), 1);
});

test("quota errors, unverified receipts and rule failures are never retried and save no answer", async (t) => {
  const broken = response();
  broken.receipt.signature.signedText += "e";
  for (const [state, mock] of [
    [
      "failed",
      () => {
        throw Error("sensitive provider error");
      },
    ],
    ["failed", () => broken],
    ["failed", () => response("Qwen/Qwen3-VL-30B-A3B-Instruct")],
    ["withheld", () => ({ ...response(), finish: "length" })],
    ["withheld", () => ({ ...response(), text: "Unacceptable secret reply." })],
    ["withheld", () => ({ ...response(), usage: { completion_tokens: 257 } })],
  ]) {
    const { dir, approval } = await plan(t);
    const chat = t.mock.fn(mock);
    assert.equal((await tickSchedule(dir, approval, chat)).state, state);
    assert.equal((await tickSchedule(dir, approval, chat)).state, "claimed");
    assert.equal(chat.mock.callCount(), 1);
    const slot = join(dir, "task-01");
    assert.deepEqual(
      (await readdir(slot)).sort(),
      state === "withheld" ? ["receipt.json", "status.json"] : ["status.json"],
    );
    assert.doesNotMatch(
      await readFile(join(slot, "status.json"), "utf8"),
      /secret|sensitive/,
    );
  }
});

test("CLI supports offline planning and cancellation without printing content", async (t) => {
  const { dir, agentFile, inputs } = await directory(t);
  const command = (...args) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../cli/schedule.mjs", import.meta.url)),
        ...args,
        "--dir",
        dir,
      ],
      { encoding: "utf8" },
    );
  const result = command(
    "prepare",
    "--agent",
    agentFile,
    "--fingerprint",
    fingerprint,
    "--input",
    inputs[0],
  );
  assert.equal(result.status, 0, result.stderr);
  const { approval } = JSON.parse(result.stdout);
  assert.doesNotMatch(result.stdout + result.stderr, /Summarize|example\.org/);
  assert.equal(command("tick").status, 2);
  assert.equal(
    command("run", "--approve", approval, "--approve", approval).status,
    2,
  );
  assert.equal(command("cancel").status, 0);
  assert.equal(JSON.parse(command("status").stdout).cancelled, true);
});
