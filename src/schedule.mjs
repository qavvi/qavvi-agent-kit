import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { verifyGpuReceipt } from "../review/src/confidential/receipt.js";
import { read } from "../cli/studio-file.mjs";
import { privatize } from "../shared/private-mask.js";
import { maskPrompt } from "../shared/prompt-guard.js";
import { studioPackageLimit, studioRelayModel } from "./studio-agent.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const timestamp = (ms) => new Date(ms).toISOString();
const encode = (value) => JSON.stringify(value, null, 2) + "\n";
const slotName = (index) => "task-" + String(index + 1).padStart(2, "0");
const maxPlan = 600_000;
const save = (path, data) =>
  writeFile(path, data, { flag: "wx", mode: 0o600, flush: true });

function check(valid) {
  if (!valid) throw Error("Unsafe or changed schedule.");
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return false;
  }
}

async function privateDirectory(path) {
  const meta = await lstat(path);
  check(
    process.getuid &&
      constants.O_NOFOLLOW &&
      meta.isDirectory() &&
      process.getuid() === meta.uid &&
      !(meta.mode & 0o077),
  );
  return realpath(path);
}

async function syncDirectory(dir) {
  const handle = await open(dir, constants.O_DIRECTORY | constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function limits(start, minutes, tasks) {
  check(
    Number.isSafeInteger(start) &&
      Number.isInteger(minutes) &&
      minutes >= 15 &&
      minutes <= 1440 &&
      Array.isArray(tasks) &&
      tasks.length > 0 &&
      tasks.length <= 12,
  );
}

// The general text masker cannot distinguish a bare local key from a
// public hash. Block both before writing a plan and on every reload. Work
// on a separate copy so the approved prompt is never silently rewritten.
function checkTaskSecrets(text) {
  const scan = text
    .normalize("NFKC")
    .replace(/\\u00([a-f\d]{2})|%([a-f\d]{2})/gi, (_, json, url) =>
      String.fromCharCode(parseInt(json ?? url, 16)),
    )
    .replace(/\p{Cf}/gu, "");
  // 64 hex covers relay and gateway keys, agent links and revocations,
  // and the payload and signature of a chat pass. Include common wrapping.
  const compact = scan.replace(/[\s:-]/g, "");
  check(
    !/[a-f\d]{64}|qavvi\.passes\.(?:(?:practice|locked)\.)?v1/i.test(compact) &&
      !/\b(?:qavvi_\w+_key|secret[_ -]?key)["']?\s*[:=]/i.test(scan) &&
      !maskPrompt(scan).kinds.some(
        (kind) => kind === "CREDENTIAL" || kind === "PRIVATE_KEY",
      ),
  );
}

function requestFor(agent, content) {
  check(
    typeof content === "string" &&
      content.trim() &&
      content.length <= 12000 &&
      !/[\p{Cc}\p{Cf}]/u.test(content.replace(/[\r\n\t]/g, "")),
  );
  checkTaskSecrets(content);
  const request = agent.prepare({
    model: agent.model.id,
    messages: [{ role: "user", content }],
  });
  check(request);
  return request;
}

// Only masked, bounded snapshots survive. No filesystem path or live source
// gets resolved from a plan when it runs. Every entry is one independent call.
export async function prepareSchedule({
  dir,
  agentFile,
  fingerprint,
  start = Date.now(),
  minutes = 60,
  inputs,
}) {
  limits(start, minutes, inputs);
  check(start >= Date.now() - 60000 && start <= Date.now() + 30 * 86400000);
  const bytes = await read(agentFile, studioPackageLimit);
  const agent = studioRelayModel({ bytes, fingerprint });
  const tasks = [];
  for (const file of inputs) {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(
      await read(file, 36000),
    );
    check(source.length <= 12000);
    checkTaskSecrets(source);
    const { messages } = privatize([{ role: "user", content: source }]);
    tasks.push(requestFor(agent, messages[0].content));
  }
  await mkdir(dir, { mode: 0o700 });
  const root = await privateDirectory(dir);
  const plan = encode({
    format: "qavvi.schedule.v1",
    id: randomUUID(),
    directoryHash: hash(root),
    fingerprint: fingerprint.toLowerCase(),
    agentId: agent.model.id,
    start: timestamp(start),
    minutes,
    tasks,
  });
  check(Buffer.byteLength(plan) <= maxPlan);
  await save(join(root, "agent.json"), bytes);
  await save(join(root, "plan.json"), plan);
  await syncDirectory(root);
  return {
    approval: hash(plan),
    model: agent.model.qavvi.gpu_model,
    checks: agent.model.qavvi.checks,
    taskCount: tasks.length,
    maxOutputTokensPerTask: agent.model.qavvi.max_tokens,
    start: timestamp(start),
    minutes,
  };
}

async function load(dir, approval) {
  const root = await privateDirectory(dir);
  const bytes = await read(join(root, "plan.json"), maxPlan);
  if (approval !== undefined) check(approval === hash(bytes));
  const plan = JSON.parse(bytes.toString("utf8"));
  const start = Date.parse(plan.start);
  const { minutes, tasks } = plan;
  limits(start, minutes, tasks);
  check(
    plan.format === "qavvi.schedule.v1" &&
      plan.directoryHash === hash(root) &&
      bytes.equals(Buffer.from(encode(plan))) &&
      plan.start === timestamp(start),
  );
  const agent = studioRelayModel({
    bytes: await read(join(root, "agent.json"), studioPackageLimit),
    fingerprint: plan.fingerprint,
  });
  check(plan.agentId === agent.model.id);
  for (const task of tasks) {
    const rebuilt = requestFor(agent, task.messages[1].content);
    check(JSON.stringify(task) === JSON.stringify(rebuilt));
  }
  return { root, agent, start, interval: minutes * 60000, tasks };
}

export async function cancelSchedule(dir) {
  const root = await privateDirectory(dir);
  check(await exists(join(root, "plan.json")));
  await mkdir(join(root, "cancelled"), { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  await syncDirectory(root);
}

const cancelled = (root) => exists(join(root, "cancelled"));

export async function scheduleStatus(dir) {
  const { root, start, interval, tasks, agent } = await load(dir);
  const stopped = await cancelled(root);
  const now = Date.now();
  const rows = [];
  for (let i = 0; i < tasks.length; i++) {
    const due = start + interval * i;
    const name = slotName(i);
    const slot = join(root, name);
    let state;
    if (await exists(slot)) {
      await privateDirectory(slot);
      state = "claimed";
      if (await exists(join(slot, "status.json"))) {
        const { outcome } = JSON.parse(
          await read(join(slot, "status.json"), 2048),
        );
        check(
          ["completed", "withheld", "failed", "cancelled", "missed"].includes(
            outcome,
          ),
        );
        state = outcome;
      }
    } else {
      state = stopped
        ? "cancelled"
        : now < due
          ? "waiting"
          : now < due + interval
            ? "due"
            : "missed";
    }
    rows.push({ name, due: timestamp(due), state });
  }
  return {
    cancelled: stopped,
    model: agent.model.qavvi.gpu_model,
    tasks: rows,
  };
}

// The only production executor is confidentialChat, which verifies the GPU
// deployment and receipt before returning text. No tool or checkout path.
export async function tickSchedule(dir, approval, confidentialChat) {
  check(typeof approval === "string" && /^[a-f0-9]{64}$/.test(approval));
  const { root, start, interval, tasks, agent } = await load(dir, approval);
  if (await cancelled(root)) return { state: "cancelled" };
  const index = Math.floor((Date.now() - start) / interval);
  if (index < 0) return { state: "waiting", nextAt: timestamp(start) };
  if (index >= tasks.length) return { state: "expired" };
  const due = start + interval * index;
  const nextAt =
    index + 1 < tasks.length ? timestamp(due + interval) : undefined;
  const name = slotName(index);
  const slot = join(root, name);
  // An exclusive durable claim BEFORE inference makes a crash consume the
  // slot. Never replay a potentially submitted attempt, even after restart.
  try {
    await mkdir(slot, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") return { state: "claimed", name, nextAt };
    throw error;
  }
  await syncDirectory(root);
  async function finish(outcome, score) {
    await save(
      join(slot, "status.json"),
      encode({ outcome, at: timestamp(Date.now()), score }),
    );
    return {
      state: outcome,
      name,
      nextAt: outcome === "cancelled" ? undefined : nextAt,
    };
  }
  if (await cancelled(root)) return finish("cancelled");
  const now = Date.now();
  if (now < due || now >= due + interval) return finish("missed");
  const task = tasks[index];
  const deadline = AbortSignal.timeout(Math.min(105000, due + interval - now));
  try {
    const result = await confidentialChat(task, deadline);
    deadline.throwIfAborted();
    const proof = await verifyGpuReceipt(result.receipt, { hardware: false });
    check(proof.model === task.model);
    await save(join(slot, "receipt.json"), JSON.stringify(result.receipt));
    const score = agent.evaluate(Buffer.from(result.text));
    if (
      score.failed ||
      result.finish !== "stop" ||
      result.usage?.completion_tokens > task.max_tokens
    ) {
      return finish("withheld", score);
    }
    await save(join(slot, "answer.txt"), result.text);
    return finish("completed", score);
  } catch {
    // Provider errors can include messages, credentials or request URLs.
    return finish("failed");
  }
}

export async function waitUntil(dir, nextAt) {
  const root = await privateDirectory(dir);
  while (!(await cancelled(root))) {
    const remaining = Date.parse(nextAt) - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(remaining, 5000)),
    );
  }
}
