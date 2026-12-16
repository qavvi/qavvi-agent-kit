import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  statSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readdirSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
const cli = "cli/capsule-devnet.mjs";

test("devnet CLI protects new wallets and refuses a noninteractive submission or unpinned verifier", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "qavvi-session-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "wallet");
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 6000,
      env: { QAVVI_DEVNET_DIR: dir },
    });
  const init = run("init");
  assert.equal(init.status, 0);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const read = (file) => JSON.parse(readFileSync(join(dir, file)));
  const policy = read("policy.json");
  assert.equal(policy.maxLamports, "1000000");
  assert.equal(
    policy.genesisHash,
    "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  );
  assert.notEqual(policy.sender, policy.recipient);
  for (const role of ["sender", "recipient"]) {
    const filename = role + ".json";
    assert.equal(statSync(join(dir, filename)).mode & 0o777, 0o600);
    const key = Uint8Array.from(read(filename));
    assert.equal(key.length, 64);
    assert.equal(
      bs58.encode(ed25519.getPublicKey(key.subarray(0, 32))),
      policy[role],
    );
    assert.equal(bs58.encode(key.subarray(32)), policy[role]);
  }
  assert(!init.stdout.includes(policy.recipient));
  for (const args of [
    ["init"],
    ["init", "--mainnet"],
    ["init", "--wallet-policy"],
    ["enroll"],
    ["enroll", "--wallet-policy", "--force"],
    ["submit"],
    ["verify"],
    ["probe"],
    ["software"],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(!result.stderr.includes(dir));
  }
  assert.deepEqual(policy, read("policy.json"));
  const measurements = Object.fromEntries(
    ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((k) => [
      k,
      "f".repeat(96),
    ]),
  );
  const config = join(dir, "worker.json");
  writeFileSync(
    config,
    JSON.stringify({
      endpoint: "http://127.0.0.1:8787/capsules",
      workerPin: "f".repeat(64),
      measurements,
    }),
    { mode: 0o600 },
  );
  assert.match(run("submit").stderr, /terminal/);
  assert.ok(!readdirSync(dir).includes("submission.json"));
  chmodSync(config, 0o644);
  assert.match(run("probe").stderr, /independently approved/);
});

test("wallet-policy enrollment sends only a nonce to the public relay and never replaces a pin", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "qavvi-enroll-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = `
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      console.log(JSON.stringify({
        url, redirect: init.redirect, credentials: init.credentials,
        keys: Object.keys(payload), fresh: /^[0-9a-f]{64}$/.test(payload.nonce),
        bearer: new Headers(init.headers).has("authorization")
      }));
      return Response.json({ error: "Missing quote" });
    };
  `;
  const run = () =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(script),
        cli,
        "enroll",
        "--wallet-policy",
      ],
      {
        encoding: "utf8",
        timeout: 6000,
        env: { QAVVI_DEVNET_DIR: dir },
      },
    );
  const release = {
    endpoint: "https://qavvi.xyz/api/solana/v1/tdx",
    measurements: Object.fromEntries(
      ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((key) => [
        key,
        "a".repeat(96),
      ]),
    ),
  };
  const save = (name, value) =>
    writeFileSync(join(dir, name), value, { mode: 0o600 });
  save("release.json", JSON.stringify(release));
  save("token.txt", "d".repeat(64));
  const result = run();
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), {
    url: release.endpoint + "/attest",
    redirect: "error",
    credentials: "omit",
    keys: ["nonce"],
    fresh: true,
    bearer: false,
  });
  assert.ok(!readdirSync(dir).includes("worker.json"));
  save(
    "release.json",
    JSON.stringify({
      ...release,
      endpoint: release.endpoint.replace("qavvi.xyz", "www.qavvi.xyz"),
    }),
  );
  const alias = run();
  assert.equal(alias.status, 1);
  assert.equal(alias.stdout, "");
  const privateEndpoint = "http://127.0.0.1:8787/capsules";
  save(
    "release.json",
    JSON.stringify({ ...release, endpoint: privateEndpoint }),
  );
  const direct = run();
  assert.equal(direct.status, 1);
  assert.equal(JSON.parse(direct.stdout).bearer, true);
  assert.ok(!readdirSync(dir).includes("worker.json"));
  save("worker.json", "preserve");
  const existing = run();
  assert.equal(existing.status, 1);
  assert.equal(existing.stdout, "");
  assert.equal(readFileSync(join(dir, "worker.json"), "utf8"), "preserve");
});
