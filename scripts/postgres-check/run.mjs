// No DATABASE_URL, inherited credentials, service commands or TCP listeners.
// The parent owns and reaps every child before removing its private directory.
import assert from "node:assert/strict";
import { execFileSync, fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

if (process.argv.length !== 2 || !process.getuid?.()) process.exit(2);
process.umask(0o077);
const abort = new AbortController();
const cancel = () => abort.abort();
const timer = setTimeout(cancel, 45000);
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);
const { signal } = abort;
const dir = realpathSync(mkdtempSync("/tmp/qavvi-pg-"));
const data = join(dir, "data");
const env = {
  LANG: "C",
  LC_ALL: "C",
  HOME: dir,
  TMPDIR: dir,
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};
const options = { cwd: dir, env };
let db, peer, bin, pgModules;
let phase = "prerequisites";
signal.addEventListener("abort", () => {
  if (peer && peer.exitCode === null && peer.signalCode === null) peer.kill("SIGKILL");
});
const report = {
  ok: false,
  offline: true,
  submitted: false,
  hardwareSimulated: true,
  rpcSimulated: true,
};

function watch(child) {
  child.on("error", cancel);
  child.done = new Promise((resolve) => child.once("close", resolve));
  return child;
}

async function start() {
  signal.throwIfAborted();
  db = watch(
    spawn(
      join(bin, "postgres"),
      [
        "-D",
        data,
        "-p",
        "5432",
        "-k",
        dir,
        "-c",
        "listen_addresses=",
        "-c",
        "unix_socket_permissions=0700",
        "-c",
        "shared_buffers=8MB",
        "-c",
        "max_connections=16",
        "-c",
        "min_wal_size=2MB",
        "-c",
        "max_wal_size=8MB",
        "-c",
        "log_min_error_statement=panic",
      ],
      { ...options, stdio: "ignore" },
    ),
  );
  const file = join(data, "postmaster.pid");
  for (;;) {
    await sleep(25, undefined, { signal });
    assert(db.pid && db.exitCode === null && db.signalCode === null);
    if (!existsSync(file)) continue;
    const pid = readFileSync(file, "utf8").split("\n");
    if (pid[7]?.trim() !== "ready") continue;
    assert.equal(+pid[0], db.pid);
    assert.equal(pid[1], data);
    assert.equal(pid[4], dir);
    assert.equal(pid[5], "");
    assert(lstatSync(join(dir, ".s.PGSQL.5432")).isSocket());
    return;
  }
}

async function stop() {
  if (!db) return;
  const child = db;
  if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGINT"); // PostgreSQL fast shutdown, limited to our own process.
  const force = setTimeout(() => child.kill("SIGQUIT"), 5000);
  const code = await child.done;
  clearTimeout(force);
  db = null;
  assert.equal(code, 0);
}

try {
  const stat = lstatSync(dir);
  assert(stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
  pgModules = dirname(dirname(createRequire(import.meta.url).resolve("pg/package.json")));
  bin = execFileSync("pg_config", ["--bindir"], options).toString().trim();
  phase = "initdb";
  execFileSync(
    join(bin, "initdb"),
    [
      "-D",
      data,
      "-U",
      "fixture_admin",
      "--auth-host=reject",
      "--auth-local=trust",
      "--no-locale",
      "-E",
      "UTF8",
      "--wal-segsize=1",
      "--no-sync",
    ],
    { ...options, timeout: 15000, stdio: "ignore" },
  );
  phase = "start";
  await start();
  phase = "fixture";
  peer = watch(
    fork(new URL("./check.mjs", import.meta.url), [], {
      cwd: dir,
      env: { ...env, NODE_PATH: pgModules },
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    }),
  );
  peer.on("close", cancel);
  let [message] = await once(peer, "message", { signal });
  if (message === "restart") {
    phase = "restart";
    await stop();
    await start();
    phase = "recovery";
    peer.send("ready");
    [message] = await once(peer, "message", { signal });
  }
  assert(message && typeof message === "object");
  Object.assign(report, message);
  phase = "exit";
  assert.equal(await peer.done, 0);
} catch {
  report.ok = false;
  report.failedAt ??= phase;
} finally {
  clearTimeout(timer);
  if (peer && peer.exitCode === null && peer.signalCode === null) {
    peer.kill("SIGKILL");
    await peer.done;
  }
  try {
    await stop();
  } catch {
    report.failedAt = "shutdown";
    report.ok = false;
  }
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify(report));
if (!report.ok) process.exitCode = 1;
