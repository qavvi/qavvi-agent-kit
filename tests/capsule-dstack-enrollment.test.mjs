import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  approvedConfig,
  checkLaunch,
  expectedRuntime,
  runtimePin,
  verifyEnrollment,
} from "../deploy/capsule-tdx/enroll.mjs";

const compose = readFileSync(
  new URL("../deploy/capsule-tdx/compose.yml.in", import.meta.url),
  "utf8",
).replace("@SHA256@", "1".repeat(64));
const app = {
  manifest_version: 2,
  name: "capsules",
  runner: "docker-compose",
  docker_compose_file: compose,
  kms_enabled: true,
  port_policy: { restrict_mode: true, ports: [{ port: 8787 }] },
  secure_time: true,
  public_logs: false,
  public_sysinfo: false,
  allowed_envs: ["QAVVI_TDX_MEASUREMENTS", "QAVVI_TDX_BEARER_HASH"],
};
const raw = JSON.stringify(app, null, 4);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const launch = {
  url: "https://tdx.example.org",
  appId: "1".repeat(40),
  instanceId: "2".repeat(40),
  composeHash: sha(raw),
  appEpoch: 0,
};

test("rebuilds Phala's independently published dstack 0.6.7 RTMR3", () => {
  // https://cloud.phala.com/reference-values/gateways/phala
  // Public gateway 1 event log SHA256 9b192a420af597613210f7c66d7980d1546e9662485e3851bb4345a28d01b1e3
  // Public gateway 1 quote SHA256 1277bb1d3f7eefeffba15ea7854111c42defa78d96a23ea56a41b9392a02d0f1
  // This is a measurement test vector, never a Capsule release pin.
  const input = {
    appId: "fd152ac7bd57f4b57c824fdc1f106f6ffa70689b",
    instanceId: "e4ce46f825d948c31fcad8392c574f0bf1b93b7a",
    composeHash:
      "15f51fd3e669bf458cb0569ccb272fd5e06746317e28eba074dcaf36b2745c42",
    appEpoch: 0,
  };
  const expected =
    "7bd03a9bcf14516ad02b60cd03f557e15cfabac2c76b21ef6522963ba471e3817fc710595b83734d562b88a945c286db";
  assert.equal(runtimePin(input, {}), expected);
  for (const change of [
    { appId: launch.appId },
    { instanceId: launch.instanceId },
    { composeHash: launch.composeHash },
    { appEpoch: 1 },
  ])
    assert.notEqual(runtimePin({ ...input, ...change }, {}), expected);
  assert.notEqual(runtimePin(input, { event_log_version: 2 }), expected);
});

test("initial app and exact docker compose must both match", () => {
  assert.match(expectedRuntime(launch, raw, compose), /^[a-f0-9]{96}$/);
  assert.throws(() => expectedRuntime(launch, raw + " ", compose), /hash/);
  assert.throws(
    () => expectedRuntime(launch, raw, compose + " "),
    /locally built/,
  );
  const duplicate = '{"public_logs":true,' + raw.slice(1);
  assert.throws(
    () =>
      expectedRuntime(
        { ...launch, composeHash: sha(duplicate) },
        duplicate,
        compose,
      ),
    /Ambiguous/,
  );
  for (const change of [
    { public_logs: true },
    { swap_size: 1024 },
    { swap_size: "2G" },
    { gateway_enabled: false },
    { tproxy_enabled: false },
    { port_policy: { restrict_mode: false, ports: [{ port: 8787 }] } },
    {
      port_policy: {
        restrict_mode: true,
        ports: [{ port: 8787 }, { port: 8090 }],
      },
    },
    { port_policy: { restrict_mode: true, ports: [{ port: 8787, pp: true }] } },
    { public_sysinfo: true },
    { allowed_envs: [...app.allowed_envs, "DSTACK_ROOT_PUBLIC_KEY"] },
    { secure_time: false },
    { init_script: "echo test" },
    { storage_fs: "ext4" },
    { local_key_provider_enabled: true },
    { kms_enabled: false },
    { key_provider_id: "f".repeat(64) },
    { runner: "bash" },
    { no_instance_id: true },
    { event_log_version: 0 },
    { requirements: { gpu_policy: {} } },
  ]) {
    const modified = JSON.stringify({ ...app, ...change });
    assert.throws(() =>
      expectedRuntime(
        { ...launch, composeHash: sha(modified) },
        modified,
        compose,
      ),
    );
  }
});

test("refuses insecure origins and malformed independent reference values", () => {
  for (const url of [
    "http://localhost",
    "https://token@example.com",
    "https://example.com/path",
    "https://example.com#frag",
    "https://example.com?token=1",
  ])
    assert.throws(() => checkLaunch({ ...launch, url }));
  for (const change of [
    { instanceId: undefined },
    { appId: 1 },
    { composeHash: "ff" },
    { appEpoch: 0.1 },
    { appEpoch: -1 },
    { appEpoch: 2 ** 32 },
    { mrConfigId: "00" },
  ])
    assert.throws(() => checkLaunch({ ...launch, ...change }));
  const zero = "0".repeat(96);
  const v1 = "01" + launch.composeHash + "0".repeat(30);
  const v3 = "03" + "3".repeat(64) + "0".repeat(30);
  assert.equal(approvedConfig(launch, zero), zero);
  assert.equal(approvedConfig(launch, v1), v1);
  assert.throws(() =>
    approvedConfig(launch, "01" + "f".repeat(64) + "0".repeat(30)),
  );
  assert.throws(() => approvedConfig(launch, v3));
  assert.equal(approvedConfig({ ...launch, mrConfigId: v3 }, v3), v3);
  assert.throws(() => approvedConfig({ ...launch, mrConfigId: v3 }, zero));
});

test("Phala v3 admits only the expected CPU profile and independently derived configuration", () => {
  const profile = {
    ...app,
    manifest_version: "3",
    key_provider: "kms",
    key_provider_id:
      "3059301306072a8648ce3d020106082a8648ce3d03010703420004e8e325a477b0bf22800dc927a46c68638938d283fe73d1f9028eeac7028193f3470122193875f598b7addc503e534712ab437b4120776bbac32ddf8897f844ee",
    gateway_enabled: true,
    tproxy_enabled: true,
    features: ["kms", "tproxy-net"],
    requirements: { platforms: ["dstack-tdx"] },
    init_script: [],
  };
  const runtime = (overrides) => {
    const wrapper = JSON.stringify({ ...profile, ...overrides });
    return expectedRuntime({ ...launch, composeHash: sha(wrapper) }, wrapper, compose);
  };
  assert.match(runtime({}), /^[0-9a-f]{96}$/);
  for (const change of [
    { features: ["kms", "tproxy-net", "extra"] },
    { key_provider_id: "ff" },
    { requirements: { platforms: ["dstack-tdx", "another"] } },
    { init_script: ["echo test"] },
    { manifest_version: 4 },
    { gateway_enabled: false },
    { swap_size: 4096 },
  ]) assert.throws(() => runtime(change));

  // Independently generated by @phala/cloud 0.7.0 getMrConfigIdV3.
  const input = { ...launch, composeHash: "a".repeat(64) };
  const expected =
    "03d650e1108b56cb27ab0d71197ea8ecd0297378da0850606711c45cfb04aa00e1000000000000000000000000000000";
  assert.equal(approvedConfig(input, expected, profile), expected);
  for (const change of [
    { instanceId: "3".repeat(40) },
    { appId: "4".repeat(40) },
    { composeHash: "5".repeat(64) },
    { mrConfigId: "0".repeat(96) },
  ]) assert.throws(() => approvedConfig({ ...input, ...change }, expected, profile));
  assert.throws(() => approvedConfig(input, "0".repeat(96), profile));
});

test("a stale challenge or malformed hardware quote cannot enroll", async () => {
  const nonce = "ab".repeat(64);
  const report_data = createHash("sha512")
    .update("qavvi/capsule-dstack-enroll-v1\0")
    .update(Buffer.from(nonce, "hex"))
    .digest("hex");
  const evidence = { report_data, app_compose: raw, quote: "aa" };
  const args = { launch, compose, nonce, evidence };
  await assert.rejects(
    verifyEnrollment({ ...args, nonce: "ac".repeat(64) }),
    /stale/,
  );
  await assert.rejects(verifyEnrollment(args), /Malformed TDX quote/);
});
