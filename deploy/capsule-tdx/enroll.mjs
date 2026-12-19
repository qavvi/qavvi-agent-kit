#!/usr/bin/env node
// Independent release gate. This file and its verifier dependencies stay outside the guest.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import dcap from "@phala/dcap-qvl";
import { verifyTdxLiteOs } from "@phala/dstack-verifier-wasm";
import {
  createTdxVerifier,
  parseQuote,
} from "../../src/capsules/tdx-verify.js";

// Pinned independently of the worker. See docs/capsule-dstack-enrollment.md.
const image =
  "e6cd2f2dad00b90830f6e4b647d98056e580590adbf70b3449830c6e69de7ca5";
// Both load orders are in measurement.tdx.cbor (SHA-256 3abc78e7e3b19add4bcd7236785abac024e68039818b48d6be0c2ac5a8e99ad7)
// under the pinned OS checksum file. Enroll only the verified boot's exact value.
const firmware = new Set([
  "83baf004a06c83f6371d4d9e19c8bb1ead734ba7696e56d6b52271011394a6f24efecc27af3b5c1da41594dbfa706e97",
  "2a674327c50218dba880066b349b8d559d749ed68dce33fd651c184a877d084b07a9e583767a7ad5da13ed91deec2b70",
]);
const kms =
  "3059301306072a8648ce3d020106082a8648ce3d03010703420004e8e325a477b0bf22800dc927a46c68638938d283fe73d1f9028eeac7028193f3470122193875f598b7addc503e534712ab437b4120776bbac32ddf8897f844ee";
const envNames = ["QAVVI_TDX_BEARER_HASH", "QAVVI_TDX_MEASUREMENTS"];
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const bytes = (s) => Buffer.from(s, "hex");
const digest = (algorithm, ...chunks) => {
  const hash = createHash(algorithm);
  for (const chunk of chunks) hash.update(chunk);
  return hash.digest();
};
const isHex = (s, n) =>
  typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);

class ReleaseError extends Error {}

function check(ok, reason) {
  if (!ok) throw new ReleaseError(reason);
}

export function checkLaunch(launch) {
  const { url, appId, instanceId, composeHash, appEpoch } = launch;
  check(
    isHex(appId, 40) &&
      isHex(instanceId, 40) &&
      isHex(composeHash, 64) &&
      (launch.mrConfigId === undefined || isHex(launch.mrConfigId, 96)) &&
      Number.isInteger(appEpoch) &&
      appEpoch >= 0 &&
      appEpoch <= 0xffffffff,
    "Require independent app ID, instance ID, app compose hash and app epoch.",
  );
  check(
    typeof url === "string" &&
      URL.canParse(url) &&
      url === new URL(url).origin &&
      url.startsWith("https://"),
    "Require the authorized guest's exact HTTPS origin.",
  );
}

// app_compose is an untrusted transport for the deployed bytes. Verify its hash
// against the deployment record AND inspect the contents against our own build.
function checkCompose(raw, local, hash) {
  check(
    typeof raw === "string" &&
      raw.length <= 65536 &&
      hex(digest("sha256", raw)) === hash,
    "Unexpected app compose hash.",
  );
  const app = JSON.parse(raw);
  // Reject duplicate keys and noncanonical escapes while allowing pretty JSON.
  const compact = raw.replace(/"(?:[^"\\]|\\.)*"|\s+/gs, (v) =>
    v.startsWith('"') ? v : "",
  );
  check(compact === JSON.stringify(app), "Ambiguous app compose JSON.");
  check(
    typeof local === "string" &&
      local.length > 0 &&
      app.runner === "docker-compose" &&
      app.docker_compose_file === local,
    "Guest differs from the locally built Docker Compose file.",
  );
  check(
    Array.isArray(app.allowed_envs) &&
      JSON.stringify([...app.allowed_envs].sort()) === JSON.stringify(envNames),
    "Unexpected guest environment permissions.",
  );
  const ports = app.port_policy?.ports;
  check(
    app.port_policy?.restrict_mode === true &&
      Array.isArray(ports) &&
      ports.length === 1 &&
      ports[0]?.port === 8787 &&
      !ports[0].pp,
    "Require only the application port, without PROXY headers.",
  );
  const v3 = ["3", 3].includes(app.manifest_version);
  check(
    v3
      ? app.key_provider === "kms" &&
          app.key_provider_id === kms &&
          app.kms_enabled === true &&
          app.gateway_enabled === true &&
          app.tproxy_enabled === true &&
          JSON.stringify(app.features) === '["kms","tproxy-net"]' &&
          JSON.stringify(app.requirements) === '{"platforms":["dstack-tdx"]}' &&
          JSON.stringify(app.init_script) === "[]"
      : [2, "2"].includes(app.manifest_version) &&
          (app.features === undefined || JSON.stringify(app.features) === "[]"),
    "Unexpected Dstack manifest or feature set.",
  );
  check(
    (app.kms_enabled === true || app.key_provider === "kms") &&
      (!app.key_provider || app.key_provider === "kms") &&
      (!app.key_provider_id || app.key_provider_id === kms) &&
      !app.local_key_provider_enabled &&
      [undefined, 0, "0", "0B"].includes(app.swap_size) &&
      app.gateway_enabled !== false &&
      app.tproxy_enabled !== false &&
      !app.public_logs &&
      !app.public_sysinfo &&
      app.secure_time === true &&
      !app.no_instance_id &&
      (!app.storage_fs || app.storage_fs === "zfs") &&
      (!app.verity_volumes || app.verity_volumes.length === 0) &&
      (!app.init_script || app.init_script.length === 0) &&
      !app.pre_launch_script &&
      !app.prelaunch_script &&
      !app.requirements?.gpu_policy &&
      [1, 2].includes(app.event_log_version ?? 1),
    "Refusing an unapproved guest launch configuration.",
  );
  return app;
}

// Dstack cc-eventlog runtime_events.rs. The application profile decides
// every extended event, including its position, independent of guest logs.
function replay(events, version) {
  let mr = Buffer.alloc(48);
  for (const [name, payload] of events) {
    const input =
      version === 1
        ? Buffer.concat([
            Buffer.from([1, 0, 0, 8]),
            Buffer.from(":" + name + ":"),
            payload,
          ])
        : JSON.stringify({ name, payload: hex(payload), type: 0x08000001 });
    mr = digest("sha384", mr, digest("sha384", input));
  }
  return hex(mr);
}

export function expectedRuntime(launch, appCompose, localCompose) {
  checkLaunch(launch);
  const app = checkCompose(appCompose, localCompose, launch.composeHash);
  return runtimePin(launch, app);
}

export function runtimePin(launch, app) {
  const epoch = Buffer.alloc(4);
  epoch.writeUInt32BE(launch.appEpoch);
  const empty = Buffer.alloc(0);
  const events = [
    ["system-preparing", empty],
    ["app-id", bytes(launch.appId)],
    ["compose-hash", bytes(launch.composeHash)],
    ...(app.init_script === ""
      ? [["init-script-hash", digest("sha256", "")]]
      : []),
    ["gpu-policy-hash", digest("sha256", "{}")],
    ["instance-id", bytes(launch.instanceId)],
    ["boot-mr-done", empty],
    ["os-image-hash", bytes(image)],
    ["key-provider", Buffer.from(JSON.stringify({ name: "kms", id: kms }))],
    ["app-epoch", epoch],
    ["storage-fs", Buffer.from("zfs")],
    ["storage-encrypted", Buffer.from("1")],
    ["system-ready", empty],
  ];
  return replay(events, app.event_log_version ?? 1);
}

// Older CPU launchers either leave MR_CONFIG_ID empty or encode the
// operator-approved app compose hash in the v1 field. Other variants require
// an exact independently approved value in the deployment record.
export function approvedConfig(launch, actual, app) {
  if (["3", 3].includes(app?.manifest_version)) {
    // Dstack MrConfigV3 canonical JSON for our CPU-only profile. All values
    // come from the operator's authenticated record and local policy.
    const doc = JSON.stringify({
      app_id: launch.appId,
      compose_hash: launch.composeHash,
      init_script_hashes: [],
      instance_id: launch.instanceId,
      key_provider: "kms",
      key_provider_id: kms,
      version: 3,
    });
    const hash = digest("sha256", "dstack-mr-config-v3:\0", doc);
    check(
      actual === "03" + hex(hash) + "0".repeat(30) &&
        (launch.mrConfigId === undefined || actual === launch.mrConfigId),
      "Unexpected v3 launch config ID.",
    );
    return actual;
  }
  const allowed =
    launch.mrConfigId === undefined
      ? ["0".repeat(96), "01" + launch.composeHash + "0".repeat(30)]
      : [launch.mrConfigId];
  check(allowed.includes(actual), "Unexpected launch config ID.");
  return actual;
}

export async function verifyEnrollment({ launch, compose, nonce, evidence }) {
  check(isHex(nonce, 128), "Invalid enrollment challenge.");
  const reportData = digest(
    "sha512",
    "qavvi/capsule-dstack-enroll-v1\0",
    bytes(nonce),
  );
  check(
    evidence.report_data === hex(reportData) &&
      typeof evidence.quote === "string" &&
      /^[0-9a-f]{2,32768}$/.test(evidence.quote) &&
      evidence.quote.length % 2 === 0,
    "Invalid or stale enrollment response.",
  );
  const app = checkCompose(evidence.app_compose, compose, launch.composeHash);
  const rtMr3 = runtimePin(launch, app);
  const quote = parseQuote(bytes(evidence.quote), reportData);
  const td = dcap.Quote.parse(quote).report.asTd10();
  const mrTd = hex(td.mrTd);
  check(
    firmware.has(mrTd) && hex(td.rtMr3) === rtMr3,
    "Unexpected TDX firmware or runtime measurement.",
  );

  // Check DCAP before feeding guest-supplied measurement material to WASM.
  // These are only candidates until the independent OS reconstruction passes.
  const pins = {
    mrTd,
    rtMr0: hex(td.rtMr0),
    rtMr1: hex(td.rtMr1),
    rtMr2: hex(td.rtMr2),
    rtMr3,
    mrConfigId: approvedConfig(launch, hex(td.mrConfigId), app),
    mrOwner: "0".repeat(96),
    mrOwnerConfig: "0".repeat(96),
  };
  await createTdxVerifier({ measurements: pins })({ quote, reportData });
  const vm = JSON.parse(evidence.vm_config);
  check(
    vm.cpu_count === 1 &&
      vm.memory_size === 2 ** 31 &&
      !vm.num_gpus &&
      !vm.num_nvswitches &&
      vm.tdx_attestation_variant === "lite" &&
      vm.os_image_hash === image,
    "Require dstack-0.6.7 CPU TDX lite on tdx.small.",
  );
  const result = verifyTdxLiteOs({
    mrtd: mrTd,
    rtmr0: pins.rtMr0,
    rtmr1: pins.rtMr1,
    rtmr2: pins.rtMr2,
    eventLog: evidence.event_log,
    vmConfig: evidence.vm_config,
  });
  check(
    result.ok && result.osImageHash === image,
    "Failed to reproduce boot measurements.",
  );
  return pins;
}

async function fetchEvidence(url, token, nonce) {
  const response = await fetch(url + "/capsules/enroll", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(20000),
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({ nonce }),
  });
  check(
    response.ok &&
      response.body &&
      response.headers.get("content-type")?.startsWith("application/json"),
    "Enrollment endpoint unavailable or unauthorized.",
  );
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= 2 * 1024 * 1024, "Oversized enrollment response.");
    chunks.push(chunk);
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
}

async function run() {
  const native = process.argv[2] === "--edgenet-native";
  check(
    process.argv.length === (native ? 4 : 3),
    "Usage: node deploy/capsule-tdx/enroll.mjs [--edgenet-native] /private/build/launch.json",
  );
  const launchPath = process.argv.at(-1);
  const dir = dirname(launchPath);
  const launch = JSON.parse(await readFile(launchPath, "utf8"));
  checkLaunch(launch);
  const compose = await readFile(join(dir, "compose.yml"), "utf8");
  const artifactFile = native ? "./edgenet-candidate.json" : "./artifact-pins.json";
  const artifact = JSON.parse(
    await readFile(new URL(artifactFile, import.meta.url), "utf8"),
  );
  check(
    hex(digest("sha256", compose)) === artifact.composeFileSha256,
    "Local Compose file differs from the reviewed release.",
  );
  const file = await open(
    join(dir, "bearer.txt"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let token;
  try {
    const s = await file.stat();
    check(
      s.isFile() &&
        s.size === 64 &&
        s.uid === process.getuid() &&
        s.nlink === 1 &&
        (s.mode & 0o077) === 0,
      "Require a private bearer file.",
    );
    token = await file.readFile("utf8");
    check(isHex(token, 64), "Invalid bearer file.");
  } finally {
    await file.close();
  }
  const nonce = hex(randomBytes(64));
  const evidence = await fetchEvidence(launch.url, token, nonce);
  const pins = await verifyEnrollment({ launch, compose, nonce, evidence });
  await writeFile(join(dir, "measurements.json"), JSON.stringify(pins), {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "Verified Intel TDX, dstack OS and Capsule deployment. Wrote measurements.json.",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run().catch((error) => {
    // Never log remote payloads or exception details that can include headers.
    console.error(
      error instanceof ReleaseError
        ? error.message
        : "Could not enroll the Capsule worker. Check local files, Intel verification and guest availability.",
    );
    process.exitCode = 1;
  });
}
